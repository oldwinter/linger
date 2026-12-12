import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";

interface PiMcpModule {
  DEFER_EXTERNAL_MCP_BY_DEFAULT: boolean;
  DEFER_EXTERNAL_MCP_MAX_CONTEXT_WINDOW: number;
  resolveDeferExternalMcp: (opts?: {
    contextWindow?: unknown;
    fallback?: unknown;
  }) => boolean;
  managedServerExposure: (
    name: string,
    opts?: {
      deferExternal?: unknown;
      contextWindow?: unknown;
      exposure?: unknown;
    },
  ) => "direct" | "deferred";
  reviewedTool: (toolName: unknown) => boolean;
}

const REVIEWED_EXACT_TOOLS = new Set([
  "bash",
  "powershell",
  "write",
  "edit",
  "list_mcp_resources",
  "read_mcp_resource",
]);

let piMcp: PiMcpModule;

beforeAll(async () => {
  const entry = new URL("../tools/pi-mcp.mjs", import.meta.url).href;
  piMcp = (await import(entry)) as PiMcpModule;
});

describe("pi-mcp property regressions", () => {
  // Universal external MCP deferral across all context windows (local and cloud),
  // with explicit env/fallback opt-out preserved.
  it("resolveDeferExternalMcp defers across all positive finite windows by default and honors explicit opt-out", () => {
    expect(piMcp.DEFER_EXTERNAL_MCP_BY_DEFAULT).toBe(true);
    expect(piMcp.DEFER_EXTERNAL_MCP_MAX_CONTEXT_WINDOW).toBe(
      Number.POSITIVE_INFINITY,
    );

    const prevEnv = process.env.LINGER_PI_DEFER_EXTERNAL_MCP;
    try {
      delete process.env.LINGER_PI_DEFER_EXTERNAL_MCP;

      // Positive finite context windows (local and cloud) always defer by default.
      const positiveFiniteArb = fc.oneof(
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.constantFrom(
          1,
          65_535,
          65_536,
          65_537,
          131_072,
          200_000,
          262_144,
          1_000_000,
          Number.MIN_VALUE,
        ),
        fc.double({ min: Number.MIN_VALUE, max: 1e7, noNaN: true }),
      );
      const fallbackArb = fc.oneof(
        fc.boolean(),
        fc.constantFrom(undefined, null, 0, 1, "", "1", "0"),
      );

      fc.assert(
        fc.property(
          positiveFiniteArb,
          fallbackArb,
          (contextWindow, fallback) => {
            expect(
              piMcp.resolveDeferExternalMcp({ contextWindow, fallback }),
            ).toBe(true);
          },
        ),
      );

      // Non-positive, NaN, +/-Infinity, or undefined windows honor explicit fallback,
      // or default to DEFER_EXTERNAL_MCP_BY_DEFAULT when fallback is omitted.
      const invalidWindowArb = fc.oneof(
        fc.integer({ min: -1_000_000, max: 0 }),
        fc.double({ max: 0, noNaN: true }),
        fc.constantFrom(
          undefined,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
          0,
          -0,
        ),
      );

      fc.assert(
        fc.property(
          invalidWindowArb,
          fallbackArb,
          (contextWindow, fallback) => {
            const expected =
              fallback === undefined
                ? piMcp.DEFER_EXTERNAL_MCP_BY_DEFAULT
                : Boolean(fallback);
            expect(
              piMcp.resolveDeferExternalMcp({ contextWindow, fallback }),
            ).toBe(expected);
          },
        ),
      );

      // Explicit env rollback ("0" / "false") disables deferral when fallback is omitted.
      process.env.LINGER_PI_DEFER_EXTERNAL_MCP = "0";
      expect(piMcp.resolveDeferExternalMcp({ contextWindow: 200_000 })).toBe(
        false,
      );
      expect(piMcp.resolveDeferExternalMcp()).toBe(false);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.LINGER_PI_DEFER_EXTERNAL_MCP;
      } else {
        process.env.LINGER_PI_DEFER_EXTERNAL_MCP = prevEnv;
      }
    }
  });

  // Universal deferral with explicit exposure: "direct" and exposure: "deferred" overrides.
  it("managedServerExposure honors explicit deferred/direct overrides, preserves computer directness, and defers external servers by default", () => {
    const serverNameArb = fc.oneof(
      fc.constant("computer"),
      fc.constantFrom(
        "github",
        "notion",
        "filesystem",
        "Computer",
        "computer2",
      ),
      fc.string({ minLength: 0, maxLength: 32 }),
    );
    const exposureArb = fc.oneof(
      fc.constant(undefined),
      fc.constantFrom("deferred", "direct", "auto", "", "DEFERRED"),
      fc.string({ minLength: 0, maxLength: 16 }),
    );
    const contextWindowArb = fc.oneof(
      fc.constant(undefined),
      fc.integer({ min: -1024, max: 1_000_000 }),
      fc.constantFrom(
        0,
        65_536,
        65_537,
        200_000,
        Number.NaN,
        Number.POSITIVE_INFINITY,
      ),
    );
    const deferExternalArb = fc.oneof(
      fc.constant(undefined),
      fc.boolean(),
      fc.constantFrom(0, 1, "", "yes"),
    );

    const prevEnv = process.env.LINGER_PI_DEFER_EXTERNAL_MCP;
    try {
      fc.assert(
        fc.property(
          serverNameArb,
          exposureArb,
          contextWindowArb,
          deferExternalArb,
          fc.constantFrom(undefined, "0", "1", "true", "false"),
          (name, exposure, contextWindow, deferExternal, envVal) => {
            if (envVal === undefined) {
              delete process.env.LINGER_PI_DEFER_EXTERNAL_MCP;
            } else {
              process.env.LINGER_PI_DEFER_EXTERNAL_MCP = envVal;
            }

            const actual = piMcp.managedServerExposure(name, {
              deferExternal,
              contextWindow,
              exposure,
            });

            const effectiveDefer =
              deferExternal === undefined
                ? piMcp.resolveDeferExternalMcp({ contextWindow })
                : Boolean(deferExternal);

            if (exposure === "deferred") {
              expect(actual).toBe("deferred");
            } else if (exposure === "direct") {
              expect(actual).toBe("direct");
            } else if (name === "computer") {
              expect(actual).toBe("direct");
            } else {
              expect(actual).toBe(effectiveDefer ? "deferred" : "direct");
            }
          },
        ),
      );
    } finally {
      if (prevEnv === undefined) {
        delete process.env.LINGER_PI_DEFER_EXTERNAL_MCP;
      } else {
        process.env.LINGER_PI_DEFER_EXTERNAL_MCP = prevEnv;
      }
    }
  });

  // Commit cc1ab2a01: pi-mcp-reviewed-tool-gate
  it("reviewedTool never throws on arbitrary JS values and matches exactly shell, write/edit, and MCP tools (cc1ab2a01)", () => {
    const nonStringArb = fc.oneof(
      fc.constantFrom(
        null,
        undefined,
        true,
        false,
        0,
        1,
        Number.NaN,
        Symbol("bash"),
        123n,
      ),
      fc.integer(),
      fc.double(),
      fc.array(fc.string()),
      fc.dictionary(fc.string(), fc.anything()),
      fc.constant({ toString: () => "bash" }),
      fc.constant(() => "mcp__x"),
    );

    fc.assert(
      fc.property(nonStringArb, (value) => {
        expect(piMcp.reviewedTool(value)).toBe(false);
      }),
    );

    const toolNameArb = fc.oneof(
      fc.constantFrom(
        "bash",
        "powershell",
        "write",
        "edit",
        "list_mcp_resources",
        "read_mcp_resource",
        "read",
        "glob",
        "grep",
        "tool_search",
        "BASH",
        "Write",
        "Edit",
        " bash",
        "bash ",
        "mcp_",
        "mcp__",
        "MCP__foo",
        "x_mcp__foo",
      ),
      fc
        .string({ minLength: 0, maxLength: 32 })
        .map((suffix) => `mcp__${suffix}`),
      fc.string({ minLength: 0, maxLength: 40 }),
    );

    fc.assert(
      fc.property(toolNameArb, (toolName) => {
        const expected =
          REVIEWED_EXACT_TOOLS.has(toolName) || toolName.startsWith("mcp__");
        expect(piMcp.reviewedTool(toolName)).toBe(expected);
      }),
    );
  });
});
