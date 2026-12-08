import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import { createModelArenaForgeClient, ModelArenaForgeApiError } from "./api";
import { formatArenaForgeError, formatIdleGateCheckDetail } from "./formatters";
import { modelArenaForgeStrings as m } from "./model-arena-forge.messages";
import type { IdleGateCheckView } from "./types";

// Covers commits aab643862 (model-arena-forge-url-encoding-and-error-decoding)
// and 305e16eac (arena-forge-error-and-idle-gate-detail-parsing).

describe("model-arena-forge API URL encoding, credentials, and error decoding [aab643862]", () => {
  const slashSegmentArb = fc
    .array(fc.stringMatching(/^[a-z0-9_-]{1,8}$/), {
      minLength: 0,
      maxLength: 3,
    })
    .chain((segments) =>
      fc
        .tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 }))
        .map(
          ([lead, trail]) =>
            `${"/".repeat(lead)}${segments.join("/")}${"/".repeat(trail)}`,
        ),
    );

  const adversarialIdArb = fc
    .array(
      fc.constantFrom("a", "1", "/", "?", "#", "%", " ", "&", "=", "-", "_"),
      { minLength: 1, maxLength: 14 },
    )
    .map((parts) => parts.join(""));

  it("stays on base origin with single-slash joins, sets credentials=include, and URI-encodes parameters", async () => {
    await fc.assert(
      fc.asyncProperty(
        slashSegmentArb,
        adversarialIdArb,
        adversarialIdArb,
        async (basePath, battleId, proposalId) => {
          const seenRequests: { init?: RequestInit; url: string }[] = [];
          const baseOrigin = "https://hub.example.test";
          const client = createModelArenaForgeClient({
            basePath,
            baseUrl: baseOrigin,
            fetchImpl: async (input, init) => {
              const url =
                typeof input === "string"
                  ? input
                  : input instanceof URL
                    ? input.toString()
                    : input.url;
              seenRequests.push({ init, url });
              return new Response(JSON.stringify({ ok: true }), {
                headers: { "content-type": "application/json" },
                status: 200,
              });
            },
          });

          await client.submitBattleVote(battleId, "a_better");
          await client.acceptSelfRefineProposal(proposalId, "v1");
          await client.getScoreboard("coding");

          expect(seenRequests).toHaveLength(3);
          for (const req of seenRequests) {
            expect(req.init?.credentials).toBe("include");
            const parsed = new URL(req.url);
            expect(parsed.origin).toBe(baseOrigin);
            expect(parsed.pathname).not.toContain("//");
          }

          // Special characters in battleId/proposalId must stay inside their path segment (never break into query/hash)
          const battleUrl = new URL(seenRequests[0]!.url);
          expect(battleUrl.search).toBe("");
          expect(battleUrl.hash).toBe("");
          expect(battleUrl.pathname).toContain(
            `/local-arena/battles/${encodeURIComponent(battleId)}/vote`,
          );

          const proposalUrl = new URL(seenRequests[1]!.url);
          expect(proposalUrl.search).toBe("");
          expect(proposalUrl.hash).toBe("");
          expect(proposalUrl.pathname).toContain(
            `/local-arena/self-refine/proposals/${encodeURIComponent(proposalId)}/accept`,
          );
        },
      ),
      { numRuns: 60 },
    );
  });

  it("decodes arbitrary malformed non-2xx error bodies into ModelArenaForgeApiError without TypeError", async () => {
    const errorPayloadArb = fc.oneof(
      fc.constant("<html>502 Bad Gateway</html>"),
      fc.constant(""),
      fc.constant("null"),
      fc.constant("123"),
      fc.constant("[]"),
      fc
        .record({
          error: fc.oneof(
            fc.constant(null),
            fc.constant("string-error"),
            fc.integer(),
            fc.record({
              code: fc.oneof(fc.string(), fc.integer(), fc.constant(null)),
              message: fc.oneof(fc.string(), fc.integer(), fc.constant(null)),
              request_id: fc.oneof(
                fc.string(),
                fc.boolean(),
                fc.constant(null),
              ),
            }),
          ),
        })
        .map((obj) => JSON.stringify(obj)),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(400, 401, 403, 404, 409, 422, 500, 502, 503),
        errorPayloadArb,
        async (status, rawBody) => {
          const client = createModelArenaForgeClient({
            baseUrl: "https://hub.example.test",
            fetchImpl: async () => new Response(rawBody, { status }),
          });

          let caught: unknown;
          try {
            await client.getLoraForgeOverview();
          } catch (error) {
            caught = error;
          }

          expect(caught).toBeInstanceOf(ModelArenaForgeApiError);
          const apiErr = caught as ModelArenaForgeApiError;
          expect(apiErr.status).toBe(status);
          expect(typeof apiErr.message).toBe("string");
          if (apiErr.code !== undefined) {
            expect(typeof apiErr.code).toBe("string");
          }
          if (apiErr.requestId !== undefined) {
            expect(typeof apiErr.requestId).toBe("string");
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("arena-forge error and idle-gate detail formatters [305e16eac]", () => {
  const numStrArb = fc.oneof(
    fc.integer({ min: 0, max: 10_000 }).map(String),
    fc
      .tuple(fc.integer({ min: 0, max: 500 }), fc.integer({ min: 0, max: 99 }))
      .map(([whole, frac]) => `${whole}.${frac}`),
  );
  const thermalStateArb = fc.constantFrom(
    "nominal" as const,
    "fair" as const,
    "serious" as const,
    "critical" as const,
  );
  const checkIdArb = fc.constantFrom<IdleGateCheckView["id"]>(
    "power",
    "idle_slots",
    "user_idle",
    "thermal",
    "memory",
  );

  it("extracts structured parameters across all idle-gate check detail formats", () => {
    fc.assert(
      fc.property(
        numStrArb,
        numStrArb,
        thermalStateArb,
        thermalStateArb,
        fc.integer({ min: 0, max: 64 }),
        (n1, n2, thermalA, thermalB, activeCount) => {
          expect(
            formatIdleGateCheckDetail(
              {
                detail: `Running on battery (${n1}%)`,
                id: "power",
                passed: false,
              },
              translate,
            ),
          ).toContain(n1);

          expect(
            formatIdleGateCheckDetail(
              {
                detail: `${activeCount} interactive inference slot(s) currently active`,
                id: "idle_slots",
                passed: false,
              },
              translate,
            ),
          ).toContain(String(activeCount));

          expect(
            formatIdleGateCheckDetail(
              {
                detail: `Host idle for ${n1}s`,
                id: "user_idle",
                passed: true,
              },
              translate,
            ),
          ).toContain(n1);

          const activeUser = formatIdleGateCheckDetail(
            {
              detail: `User active (idle ${n1}s < required ${n2}s)`,
              id: "user_idle",
              passed: false,
            },
            translate,
          );
          expect(activeUser).toContain(n1);
          expect(activeUser).toContain(n2);

          const thermalWithTemp = formatIdleGateCheckDetail(
            {
              detail: `Thermal ${thermalA} (${n1} C)`,
              id: "thermal",
              passed: true,
            },
            translate,
          );
          expect(thermalWithTemp).toContain(n1);

          const thermalExceeded = formatIdleGateCheckDetail(
            {
              detail: `Thermal state "${thermalA}" exceeds threshold "${thermalB}"`,
              id: "thermal",
              passed: false,
            },
            translate,
          );
          expect(thermalExceeded.length).toBeGreaterThan(0);

          const gpuExceeded = formatIdleGateCheckDetail(
            {
              detail: `GPU temperature ${n1} C exceeds ceiling ${n2} C`,
              id: "thermal",
              passed: false,
            },
            translate,
          );
          expect(gpuExceeded).toContain(n1);
          expect(gpuExceeded).toContain(n2);

          const memOk = formatIdleGateCheckDetail(
            {
              detail: `${n1} GiB free memory headroom`,
              id: "memory",
              passed: true,
            },
            translate,
          );
          expect(memOk).toContain(n1);

          const memLow = formatIdleGateCheckDetail(
            {
              detail: `Free memory ${n1} GiB below required ${n2} GiB`,
              id: "memory",
              passed: false,
            },
            translate,
          );
          expect(memLow).toContain(n1);
          expect(memLow).toContain(n2);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("returns unrecognized idle-gate details verbatim without throwing", () => {
    fc.assert(
      fc.property(
        checkIdArb,
        fc
          .string({ maxLength: 64 })
          .map((value) => `custom-unrecognized:${value}`),
        (id, detail) => {
          expect(
            formatIdleGateCheckDetail({ detail, id, passed: true }, translate),
          ).toBe(detail);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("maps transport failures to localized unavailable hint and falls back cleanly for empty or non-Error values", () => {
    const transportMsgArb = fc.constantFrom(
      "Failed to fetch",
      "fetch failed",
      "Load failed",
      "NetworkError when attempting to fetch resource.",
      "connect ECONNREFUSED 127.0.0.1:8080",
      "net::ERR_CONNECTION_REFUSED",
      "Unable to connect to local server",
      "connection refused by peer",
    );

    fc.assert(
      fc.property(
        transportMsgArb,
        fc.string({ minLength: 1, maxLength: 32 }),
        (msg, fallback) => {
          expect(
            formatArenaForgeError(new Error(msg), fallback, translate),
          ).toBe(translate(m.localInferenceUnavailable));
        },
      ),
      { numRuns: 60 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.integer(),
          fc.string(),
          fc.constant(new Error("")),
          fc.constant(new Error("   \t\n  ")),
        ),
        fc.string({ minLength: 1, maxLength: 32 }),
        (err, fallback) => {
          expect(formatArenaForgeError(err, fallback, translate)).toBe(
            fallback,
          );
        },
      ),
      { numRuns: 60 },
    );
  });
});
