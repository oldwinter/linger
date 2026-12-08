import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { createVoiceCompanionClient, VoiceCompanionApiError } from "./api";

// Covers commit 7a5485b92 (voice-companion-html-spa-fallback-classification).
describe("voice-companion API HTML SPA fallback classification [7a5485b92]", () => {
  const htmlContentTypeArb = fc.constantFrom(
    "text/html",
    "TEXT/HTML",
    "Text/Html; charset=utf-8",
    "text/html; charset=UTF-8",
  );
  const nonHtmlContentTypeArb = fc.constantFrom(
    "",
    "application/json",
    "application/json; charset=utf-8",
    "text/plain",
    "application/octet-stream",
  );
  const whitespaceArb = fc
    .array(fc.constantFrom(" ", "\t", "\n", "\r"), { maxLength: 6 })
    .map((parts) => parts.join(""));

  it("rejects non-empty text/html responses and any '<'-prefixed body with VoiceCompanionApiError(404, NOT_FOUND)", async () => {
    const htmlBodyArb = fc
      .tuple(
        whitespaceArb,
        fc.constantFrom(
          "<!doctype html><html><body>Linger</body></html>",
          "<html><head></head><body>SPA</body></html>",
          "<div>fallback</div>",
          "<!-- comment -->",
          "<",
        ),
      )
      .map(([ws, html]) => `${ws}${html}`);

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.tuple(
            htmlContentTypeArb,
            fc
              .string({ minLength: 1, maxLength: 64 })
              .filter((s) => s.trim().length > 0),
          ),
          fc.tuple(nonHtmlContentTypeArb, htmlBodyArb),
        ),
        async ([contentType, body]) => {
          const client = createVoiceCompanionClient({
            baseOrigin: "https://hub.example.test",
            fetchImpl: async () =>
              new Response(body, {
                headers: contentType ? { "content-type": contentType } : {},
                status: 200,
              }),
          });

          let caught: unknown;
          try {
            await client.listVoices();
          } catch (error) {
            caught = error;
          }

          expect(caught).toBeInstanceOf(VoiceCompanionApiError);
          const apiErr = caught as VoiceCompanionApiError;
          expect(apiErr.status).toBe(404);
          expect(apiErr.code).toBe("NOT_FOUND");
        },
      ),
      { numRuns: 80 },
    );
  });

  it("resolves whitespace-only 200 bodies to {} and decodes valid JSON objects faithfully", async () => {
    await fc.assert(
      fc.asyncProperty(
        whitespaceArb,
        nonHtmlContentTypeArb,
        async (wsBody, contentType) => {
          const client = createVoiceCompanionClient({
            baseOrigin: "https://hub.example.test",
            fetchImpl: async () =>
              new Response(wsBody, {
                headers: contentType ? { "content-type": contentType } : {},
                status: 200,
              }),
          });
          const result = await client.getLatestBriefing();
          expect(result).toEqual({});
        },
      ),
      { numRuns: 50 },
    );

    const payloadArb = fc.record({
      briefing: fc.constant(null),
      extra: fc.oneof(fc.string({ maxLength: 24 }), fc.integer(), fc.boolean()),
    });

    await fc.assert(
      fc.asyncProperty(
        whitespaceArb,
        payloadArb,
        nonHtmlContentTypeArb,
        async (ws, payload, contentType) => {
          const client = createVoiceCompanionClient({
            baseOrigin: "https://hub.example.test",
            fetchImpl: async () =>
              new Response(`${ws}${JSON.stringify(payload)}${ws}`, {
                headers: contentType ? { "content-type": contentType } : {},
                status: 200,
              }),
          });
          const result = await client.getLatestBriefing();
          expect(result).toEqual(payload);
        },
      ),
      { numRuns: 60 },
    );
  });
});
