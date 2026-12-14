import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  createHerdrCoreClient,
  HerdrCoreApiError,
  isHerdrCoreNotInstalledError,
  type HerdrCoreApiErrorKind,
} from "./api";

const VALID_KINDS = new Set<HerdrCoreApiErrorKind>([
  "not_implemented",
  "not_installed",
  "unavailable",
  "offline",
  "blocked",
  "not_found",
  "conflict",
  "payload_too_large",
  "error",
]);

function varyCase(input: string, upper: boolean): string {
  return upper ? input.toUpperCase() : input.toLowerCase();
}

// Covers commit fee4afd48 (herdr-core-http-error-classification).
describe("herdr-core HTTP error classification property invariants [fee4afd48]", () => {
  const statusArb = fc.constantFrom(
    400,
    401,
    403,
    404,
    409,
    413,
    422,
    500,
    501,
    502,
    503,
    504,
  );
  const codeArb = fc.oneof(
    fc.constant(undefined),
    fc.constantFrom(
      "NOT_FOUND",
      "LOCAL_COMPUTER_NOT_FOUND",
      "HERDR_CORE_NOT_FOUND",
      "BLOCKED",
      "PAYLOAD_TOO_LARGE",
      "LOCAL_COMPUTER_OFFLINE",
      "COMPUTER_OFFLINE",
      "HERDR_CORE_OFFLINE",
      "HERDR_CORE_NOT_INSTALLED",
      "SOME_OTHER_CODE",
    ),
    fc.stringMatching(/^[A-Za-z0-9_]{0,20}$/),
  );
  const messageArb = fc.oneof(
    fc.string({ maxLength: 60 }),
    fc.constantFrom(
      "herdr-core is not installed on this computer",
      "Binary NOT INSTALLED in PATH",
      "not installed.",
      "cannotinstalled",
      "not installedyet",
      "service temporarily unavailable",
    ),
  );

  it("classifies HTTP errors deterministically with offline code precedence over HTTP status and 404 HERDR_CORE_NOT_FOUND -> not_found", async () => {
    await fc.assert(
      fc.asyncProperty(
        statusArb,
        codeArb,
        fc.boolean(),
        messageArb,
        async (status, rawCode, uppercaseCode, message) => {
          const code =
            rawCode === undefined
              ? undefined
              : varyCase(rawCode, uppercaseCode);
          const client = createHerdrCoreClient({
            baseOrigin: "https://hub.example.test",
            computerId: "comp-1",
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  error: {
                    ...(code !== undefined ? { code } : {}),
                    message,
                  },
                }),
                {
                  headers: { "content-type": "application/json" },
                  status,
                },
              ),
          });

          let caught: unknown;
          try {
            await client.getStatus();
          } catch (error) {
            caught = error;
          }

          expect(caught).toBeInstanceOf(HerdrCoreApiError);
          const err = caught as HerdrCoreApiError;
          expect(VALID_KINDS.has(err.kind)).toBe(true);
          expect(err.status).toBe(status);

          const effectiveCode = code || undefined;
          const upper = effectiveCode?.toUpperCase();
          const effectiveMessage = message || `Request failed (${status})`;

          if (
            upper === "LOCAL_COMPUTER_OFFLINE" ||
            upper === "COMPUTER_OFFLINE" ||
            upper === "HERDR_CORE_OFFLINE"
          ) {
            // Structured offline codes always beat HTTP status (409/502/503/504) and message text.
            expect(err.kind).toBe("offline");
            expect(isHerdrCoreNotInstalledError(err)).toBe(false);
          } else if (status === 501) {
            expect(err.kind).toBe("not_implemented");
          } else if (status === 404) {
            if (
              upper === "NOT_FOUND" ||
              upper === "LOCAL_COMPUTER_NOT_FOUND" ||
              upper === "HERDR_CORE_NOT_FOUND"
            ) {
              expect(err.kind).toBe("not_found");
            } else {
              expect(err.kind).toBe("not_implemented");
            }
          } else if (status === 409) {
            expect(err.kind).toBe(upper === "BLOCKED" ? "blocked" : "conflict");
          } else if (status === 413 || upper === "PAYLOAD_TOO_LARGE") {
            expect(err.kind).toBe("payload_too_large");
          } else if (status === 502 || status === 503 || status === 504) {
            if (
              upper === "HERDR_CORE_NOT_INSTALLED" ||
              /\bnot installed\b/i.test(effectiveMessage)
            ) {
              expect(err.kind).toBe("not_installed");
              expect(isHerdrCoreNotInstalledError(err)).toBe(true);
            } else {
              expect(err.kind).toBe("unavailable");
              expect(isHerdrCoreNotInstalledError(err)).toBe(false);
            }
          } else {
            expect(err.kind).toBe("error");
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("isHerdrCoreNotInstalledError rejects non-HerdrCoreApiError values and detects not_installed kind or code", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.string(),
          fc.integer(),
          fc.constant(new Error("not installed")),
          fc.constant({
            kind: "not_installed",
            code: "HERDR_CORE_NOT_INSTALLED",
          }),
        ),
        (nonApiError) => {
          expect(isHerdrCoreNotInstalledError(nonApiError)).toBe(false);
        },
      ),
      { numRuns: 50 },
    );

    fc.assert(
      fc.property(
        fc.constantFrom<HerdrCoreApiErrorKind>(...VALID_KINDS),
        fc.option(
          fc.constantFrom(
            "HERDR_CORE_NOT_INSTALLED",
            "herdr_core_not_installed",
            "Herdr_Core_Not_Installed",
            "OTHER_ERROR",
          ),
          { nil: undefined },
        ),
        messageArb,
        (kind, code, message) => {
          const err = new HerdrCoreApiError({
            code,
            kind,
            message,
            status: 503,
          });
          const expected =
            kind === "not_installed" ||
            code?.toUpperCase() === "HERDR_CORE_NOT_INSTALLED" ||
            (kind === "unavailable" && /\bnot installed\b/i.test(message));
          expect(isHerdrCoreNotInstalledError(err)).toBe(expected);
        },
      ),
      { numRuns: 100 },
    );
  });
});
